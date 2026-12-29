import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const d = require('./backup-drill.js');

const NOW = new Date('2026-10-22T12:00:00Z');
const weekly = (date, files = d.WEEKLY_FILES) => files.map((f) => `2026-10-18 06:10:00 1234 weekly/${date}/${f}`).join('\n');
const daily = (date, run, files = d.DAILY_FILES) => files.map((f) => `2026-10-21 05:30:00 99 daily/${date}/run-${run}/${f}`).join('\n');

test('pickLatestSet: newest complete weekly set wins, partial newer set skipped', () => {
  const listing = [weekly('2026-10-18'), weekly('2026-10-11'), weekly('2026-10-19', ['MANIFEST.sha256'])].join('\n');
  assert.equal(d.pickLatestSet('weekly', listing, NOW).prefix, 'weekly/2026-10-18');
});
test('pickLatestSet: daily picks highest run id on the newest date', () => {
  const listing = [daily('2026-10-21', 100), daily('2026-10-21', 250), daily('2026-10-20', 999)].join('\n');
  assert.equal(d.pickLatestSet('daily', listing, NOW).prefix, 'daily/2026-10-21/run-250');
});
test('pickLatestSet: per-run weekly folders (BRO-6132 bucket lock) and re-run attempts', () => {
  const runWeekly = (date, run) => d.WEEKLY_FILES.map((f) => `x 1 1 weekly/${date}/${run}/${f}`).join('\n');
  // A legacy flat set and a per-run set on the same date: the run folder wins.
  let listing = [weekly('2026-10-18'), runWeekly('2026-10-18', 'run-500')].join('\n');
  assert.equal(d.pickLatestSet('weekly', listing, NOW).prefix, 'weekly/2026-10-18/run-500');
  // A re-run attempt beats attempt 1 of the same run, and a partial attempt is skipped.
  listing = [runWeekly('2026-10-18', 'run-500-1'), runWeekly('2026-10-18', 'run-500-2'),
    'x 1 1 weekly/2026-10-18/run-500-3/MANIFEST.sha256'].join('\n');
  assert.equal(d.pickLatestSet('weekly', listing, NOW).prefix, 'weekly/2026-10-18/run-500-2');
  listing = [daily('2026-10-21', 250), daily('2026-10-21', '250-2')].join('\n');
  assert.equal(d.pickLatestSet('daily', listing, NOW).prefix, 'daily/2026-10-21/run-250-2');
});
test('pickLatestSet: stale newest set fails loudly', () => {
  assert.throws(() => d.pickLatestSet('weekly', weekly('2026-09-20'), NOW), /backups have stopped/);
  assert.throws(() => d.pickLatestSet('daily', daily('2026-10-10', 1), NOW), /days old/);
});
test('pickLatestSet: no complete set / unknown kind throw', () => {
  assert.throws(() => d.pickLatestSet('weekly', weekly('2026-10-18', ['MANIFEST.sha256']), NOW), /no complete weekly/);
  assert.throws(() => d.pickLatestSet('monthly', '', NOW), /unknown kind/);
});

function makeExport({ rows = 3, manifestRows = 3, auth = 2, manifestAuth = 2 } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'drill-test-'));
  fs.mkdirSync(path.join(dir, 'tables'));
  fs.writeFileSync(path.join(dir, 'tables', 'lists.ndjson'), Array.from({ length: rows }, (_, i) => JSON.stringify({ id: i })).join('\n') + (rows ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'auth_users.ndjson'), Array.from({ length: auth }, (_, i) => JSON.stringify({ id: `u${i}` })).join('\n') + (auth ? '\n' : ''));
  fs.writeFileSync(path.join(dir, 'BACKUP_MANIFEST.json'), JSON.stringify({ tables: { lists: { rows: manifestRows, pk: ['id'] } }, auth_users: manifestAuth }));
  return dir;
}
test('recountExport: matching export has no problems and returns counts only', () => {
  const dir = makeExport();
  const r = d.recountExport(dir, path.join(dir, 'BACKUP_MANIFEST.json'));
  assert.deepEqual(r.problems, []);
  assert.deepEqual(r.counts, { lists: 3, auth_users: 2 });
});
test('recountExport: truncated table, empty auth and manifest drift are all reported', () => {
  assert.match(d.recountExport(makeExport({ rows: 2 })).problems.join(), /lists: file has 2 rows, manifest says 3/);
  assert.match(d.recountExport(makeExport({ auth: 0, manifestAuth: 0 })).problems.join(), /auth_users.ndjson is missing or empty/);
  const dir = makeExport();
  const other = path.join(dir, 'outer.json');
  fs.writeFileSync(other, JSON.stringify({ tables: {}, auth_users: 9 }));
  assert.match(d.recountExport(dir, other).problems.join(), /differs from the one inside/);
});
test('countLines ignores blank lines and handles a missing trailing newline', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'drill-cl-')), 'x.ndjson');
  fs.writeFileSync(f, '{"a":1}\n\n{"a":2}');
  assert.equal(d.countLines(f), 2);
});

// BRO-10080. Run the drill as a separate process on the same files the
// recount sees. No target, network calls or inherited credentials.
function archive(t, change = '') {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'private drill '));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const dir = path.join(temp, 'drill', 'supabase', 'data');
  fs.mkdirSync(path.join(dir, 'tables'), { recursive: true });
  const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
  const tables = {
    profiles: [{ id: id(1) }],
    lists: [{ id: id(2), user_id: id(1), name: 'Private list' }],
    list_items: [{ id: id(3), list_id: id(2), show_id: 'one' }, { id: id(4), list_id: id(2), show_id: 'two' }],
    // Planning checks configuration too. Actual recovery must exclude it.
    money_welcome_kick_config: [{ id: true }],
  };
  if (change === 'duplicate') tables.list_items[1].id = id(3);
  if (change === 'orphan') tables.list_items[1].list_id = id(8);
  if (change === 'config') tables.money_welcome_kick_config[0].id = false;
  if (change === 'unknown') tables.unrecognized = [{ id: id(7) }];
  const manifest = { created: '2026-12-01T00:00:00Z', tables: {}, auth_users: 1 };
  function write(name, rows, partial) {
    const data = rows.map(row => JSON.stringify(row)).join('\n') + '\n';
    fs.writeFileSync(path.join(dir, name), partial ? data.slice(0, -4) : data);
  }
  for (const [name, rows] of Object.entries(tables)) {
    manifest.tables[name] = { rows: rows.length, pk: ['id'] };
    write('tables/' + name + '.ndjson', rows, name === 'list_items' && change === 'partial');
  }
  write('auth_users.ndjson', [{ id: id(1), email: 'private@example.invalid' }], change === 'account');
  if (change === 'keys') manifest.tables.lists.pk = ['user_id'];
  if (change === 'external') delete manifest.tables.lists;
  fs.writeFileSync(path.join(dir, 'BACKUP_MANIFEST.json'), JSON.stringify(manifest));
  return { temp, dir };
}

const cli = require.resolve('../backup-restore-drill.js');
function checkPlan(temp, ok, ...extra) {
  const r = spawnSync(process.execPath, [cli, 'plan', ...extra], {
    env: { RUNNER_TEMP: temp }, encoding: 'utf8', timeout: 10000,
  });
  assert.equal(r.status, ok ? 0 : 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, ok ? '' : 'Offline import plan unconfirmed.\n');
}

test('offline plan checks the listed data even when the counts still match', t => {
  for (const change of ['', 'partial', 'account', 'duplicate', 'orphan', 'keys', 'external', 'config', 'unknown']) {
    const { temp, dir } = archive(t, change);
    assert.deepEqual(d.recountExport(dir).problems, [], change);
    if (change === 'external') {
      // Normal subset imports may refer to existing parents on a target. A
      // complete recovery drill must resolve them using only the archive.
      const { prepareRestore } = require('./supabase-restore-plan');
      const plan = prepareRestore({ dir, includeAuth: true, skipConfig: false });
      assert.deepEqual([...plan.external], ['lists']);
    }
    checkPlan(temp, change === '');
  }
});

test('offline plan only reads the fixed drill directory and reports a generic failure', t => {
  const { temp, dir } = archive(t);
  checkPlan('', false);
  checkPlan('relative', false);
  checkPlan(temp, false, dir);
  checkPlan(temp, false, '--help');
  checkPlan(temp, false, '--apply');
  const moved = path.join(temp, 'elsewhere');
  fs.renameSync(dir, moved);
  checkPlan(temp, false);
  fs.symlinkSync(moved, dir, 'junction');
  checkPlan(temp, false);
});

test('hosted drill only accepts a temporary restore-drill branch of the live project', () => {
  const prod = 'a'.repeat(20); const target = 'b'.repeat(20);
  const branch = { name: 'restore-drill-1', project_ref: target, parent_project_ref: prod, is_default: false, persistent: false };
  const main = { name: 'main', project_ref: prod, parent_project_ref: prod, is_default: true, persistent: true };
  const check = (b, t = target, p = prod) => d.hostedTargetProblem(t, p, b);
  assert.equal(check([main, branch]), null);
  assert.match(check([main, branch], prod), /live project/);
  assert.match(check([main]), /not a branch/);
  assert.match(check({ message: 'nope' }), /unavailable/);
  assert.match(check([branch], ''), /not a project ref/);
  assert.match(check([branch], target, ''), /missing/);
  for (const change of [{ is_default: true }, { persistent: true }, { persistent: undefined }, { parent_project_ref: 'c'.repeat(20) }, { name: 'preview' }]) {
    assert.ok(check([{ ...branch, ...change }]), JSON.stringify(change));
  }
});

test('a partial (hosted) drill never resets the monthly staleness alarm', () => {
  const root = path.join(import.meta.dirname, '../../.github/workflows');
  const drillYml = fs.readFileSync(path.join(root, 'backup-restore-drill.yml'), 'utf8');
  assert.match(drillYml, /^run-name: .*inputs\.hosted_target && ' \(partial drill\)'/m);
  const health = fs.readFileSync(path.join(root, 'check-cron-health.yml'), 'utf8');
  const filter = health.match(/LAST_RUN=.*LAST_RUN_RAW" \| jq -r '([^']+)'/)[1];
  const anyFilter = health.match(/LATEST_ANY=.*LATEST_RAW" \| jq -r '([^']+)'/)[1];
  const latest = runs => JSON.parse(spawnSync('jq', [filter], { input: JSON.stringify(runs), encoding: 'utf8' }).stdout);
  const full = { displayTitle: 'Backup Restore Drill', createdAt: 'old' };
  const partial = { displayTitle: 'Backup Restore Drill (partial drill)', createdAt: 'new' };
  assert.equal(latest([partial, full]).createdAt, 'old');
  assert.equal(latest([{ createdAt: 'x' }, full]).createdAt, 'x');
  assert.deepEqual(latest([partial]), {});
  assert.deepEqual(latest([]), {});
  // A partial run must not stand in for the latest full run's outcome either.
  const outcome = runs => spawnSync('jq', ['-r', anyFilter], { input: JSON.stringify(runs), encoding: 'utf8' }).stdout.trim();
  assert.equal(outcome([{ ...partial, conclusion: 'success' }, { ...full, conclusion: 'failure' }]), 'failure');
  assert.equal(outcome([{ ...full, conclusion: 'success' }]), 'success');
  assert.equal(outcome([]), 'missing');
});

test('schema and private files must be in the archive and match the manifest', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'extras-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'schema')); fs.mkdirSync(path.join(dir, 'files', 'diary-photos', 'u'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'schema', 'pre.sql'), 'create table public.reviews (id uuid);\n');
  fs.writeFileSync(path.join(dir, 'schema', 'post.sql'), 'CREATE TRIGGER a BEFORE INSERT ON public.reviews;\n');
  fs.writeFileSync(path.join(dir, 'files', 'diary-photos', 'u', 'p.jpg'), 'abc');
  const good = { created: '2027-01-05T00:00:00Z', tables: { reviews: {} }, schema: { counts: { triggers: 1 } }, files: { saved: 1, bytes: 3 }, sign_in: { saved: 1 } };
  fs.writeFileSync(path.join(dir, 'sign-in-settings.json'), '{"settings":{"site_url":"x"},"leftOut":[]}');
  const check = (over) => d.extrasProblems(dir, { ...good, ...over });
  assert.deepEqual(check({}), []);
  assert.match(check({ tables: { reviews: {}, push_log: {} } })[0], /push_log/);
  assert.match(check({ schema: { counts: { triggers: 2 } } })[0], /triggers/);
  assert.match(check({ files: { saved: 1, bytes: 9 } })[0], /private files/);
  assert.match(check({ files: { saved: 1, bytes: 3, failed: { 'HTTP 500': 2 } } })[0], /2 private files not saved: HTTP 500/);
  assert.match(check({ files: { saved: 0, bytes: 0, failed: {} } })[0], /listing came back empty/);
  assert.match(check({ files: { error: 'HTTP 500' } })[0], /files not saved: HTTP 500/);
  assert.equal(check({ schema: undefined, files: undefined }).length, 2);
  assert.match(check({ sign_in: undefined })[0], /sign-in settings not saved: missing/);
  assert.match(check({ sign_in: { error: 'HTTP 500' } })[0], /sign-in settings not saved: HTTP 500/);
  assert.equal(check({ sign_in: { error: 'x' }, tables: { push_log: {} } }).length, 2); // never hides other problems
  assert.match(check({ sign_in: { saved: 9 } })[0], /sign-in settings not saved/);
  assert.deepEqual(check({ sign_in: undefined, created: '2026-12-29T03:51:19Z' }), []);
  assert.deepEqual(check({ schema: undefined, files: undefined, sign_in: undefined, created: '2026-12-20T00:00:00Z' }), []);
  assert.equal(check({ schema: { error: 'x' }, files: undefined, created: '2026-12-29T00:00:00Z' }).length, 2);
});
