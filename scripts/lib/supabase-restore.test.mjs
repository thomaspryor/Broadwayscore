// Drive the actual manual command. No ambient credentials or network.
import { test } from 'node:test';
import plan from './supabase-restore-plan.js';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../supabase-backup-restore.js', import.meta.url));
const id = n => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const target = 'https://rehearsal.supabase.co';
const user = { id: id(1), email: 'example@example.invalid' };
const graph = {
  list_items: [{ id: id(3), list_id: id(2), show_id: 'test' }],
  lists: [{ id: id(2), user_id: user.id, name: 'Matinees' }],
  profiles: [{ id: user.id }],
};
const keys = { score_calls: ['user_id', 'show_id'], score_call_shows: ['show_id'], diary_shares: ['user_id'],
  plan_shares: ['user_id'], user_follows: ['user_id', 'key'], money_scorecard_signups: ['email'] };
const entry = { id: id(1), email: user.email, picks: ['a'], total_cost: 12, season: '2025-26' };
const share = { user_id: user.id, token: 'a'.repeat(32), display_name: 'Fixture' };

// Registered as a preload in a fresh child so even the pre-fix CLI cannot send a request.
function stub() {
  const { appendFileSync } = require('node:fs');
  const { TRACE, FAULT } = process.env;
  const persisted = new Map();
  global.fetch = async (url, opts) => {
    const u = new URL(url);
    const table = u.pathname.split('/').pop();
    const verb = opts.method || 'GET';
    const rows = opts.body ? JSON.parse(opts.body) : null;
    appendFileSync(TRACE, JSON.stringify([verb, table, rows?.length, opts.redirect]) + '\n');
    if (!(opts.signal instanceof AbortSignal)) throw Error('missing timeout');
    const response = (x, status = 200) => new Response(JSON.stringify(x), { status });
    if (u.origin !== 'https://rehearsal.supabase.co') throw Error('unexpected target');
    if (verb === 'GET') {
      if (table === 'lists' && FAULT === 'schema' && u.searchParams.get('select').split(',').includes('name')) {
        return response({ message: 'fake-secret' }, 400);
      }
      if (persisted.has(table)) {
        const auth = table === 'users';
        const limit = Number(u.searchParams.get(auth ? 'per_page' : 'limit'));
        const start = auth ? (Number(u.searchParams.get('page')) - 1) * limit : Number(u.searchParams.get('offset'));
        const page = persisted.get(table).slice(start, start + limit);
        if (auth && FAULT === 'lost-account') return response({ users: [] });
        if (table === 'profiles' && FAULT === 'lost-row') return response([]);
        if (table === 'lists' && FAULT === 'extra-row' && start === 0) page.push({ id: 'unexpected' });
        if (table === 'list_items' && FAULT === 'changed-after' && start === 500) page[0].show_id = 'changed';
        if (table === 'import_fetch_log' && FAULT === 'identity-changed' && start === 0) page[0].id++;
        return response(auth ? { users: page } : page);
      }
      if (table === 'users') return response({ users: [] });
      if (table === 'lists' && FAULT === 'existing-parent') {
        return response(u.searchParams.get('offset') === '0' ? [{ id: '00000000-0000-4000-8000-000000000002' }] : []);
      }
      if (FAULT === 'occupied' && table === 'lists') return response([{ id: 'other' }]);
      if (FAULT === 'kick' && table === 'money_welcome_kick_config') return response([{ id: true }]);
      return response([]);
    }
    if (table === 'users') {
      if (FAULT === 'wrong-id') return response({ id: 'changed' });
      if (FAULT === 'duplicate') return response({ message: 'already registered' }, 422);
      const confirmed = '2026-01-01T00:00:00Z';
      const reply = { id: rows.id, email: rows.email, phone: rows.phone };
      reply.app_metadata = { ...rows.app_metadata, provider: 'email', providers: ['email'] };
      reply.user_metadata = rows.user_metadata;
      if (FAULT === 'missing-app') delete reply.app_metadata;
      if (FAULT === 'missing-name') delete reply.user_metadata.display_name;
      if (FAULT === 'wrong-role') reply.app_metadata.roles = ['other'];
      if (FAULT === 'linked-provider' && rows.app_metadata?.providers) return response({}, 400);
      if (rows.email_confirm) reply.email_confirmed_at = confirmed;
      if (rows.phone_confirm) reply.phone_confirmed_at = confirmed;
      if (rows.ban_duration) reply.banned_until = new Date(Date.now() + parseInt(rows.ban_duration, 10) * 1000).toISOString();
      if (FAULT === 'phone' && (!rows.phone_confirm || rows.email_confirm || !rows.phone)) return response({}, 400);
      if (FAULT === 'ban' && !/^[1-9]\d*s$/.test(rows.ban_duration || '')) return response({}, 400);
      if (FAULT === 'wrong-phone') reply.phone = '10000001';
      if (FAULT === 'lost-confirmation') delete reply.phone_confirmed_at;
      if (FAULT === 'unexpected-confirmation') reply.email_confirmed_at = confirmed;
      if (FAULT === 'ignored-ban') delete reply.banned_until;
      persisted.set(table, [...(persisted.get(table) || []), reply]);
      return response(reply);
    }
    if (FAULT === 'bad-body') return response({ message: 'example@example.invalid' }, 400);
    if (FAULT === 'timeout') throw Error('example@example.invalid');
    if (FAULT === 'truncated') return response([]);
    if (FAULT === 'second-batch' && table === 'list_items' && rows.length === 1) return response([{ ...rows[0], id: null }]);
    if (FAULT === 'rewrite') return response(rows.map(r => ({ ...r, token: 'unwanted' })));
    if (FAULT.startsWith('identity') && rows[0].id !== undefined) return response({ code: '428C9' }, 400);
    if (FAULT === 'lookalike') return response({ code: '42501', message: 'non-DEFAULT value' }, 400);
    const saved = rows.map((r, i) => r.id === undefined && table === 'import_fetch_log' ? { ...r, id: i + 1 } : r);
    persisted.set(table, [...(persisted.get(table) || []), ...saved]);
    return response(FAULT === 'reordered' ? saved.reverse() : saved, 201);
  };
}

function run({ tables = graph, auth = [user], edit, extra = [], fault = '', url = target,
  apply = true, includeAuth = true, prod = 'production' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'restore-test-'));
  try {
    const manifest = { created: '2026-01-02T00:00:00.000Z', tables: {}, auth_users: auth.length };
    const trace = join(dir, 'calls');
    mkdirSync(join(dir, 'tables'));
    const ndjson = (file, rows) => writeFileSync(join(dir, file + '.ndjson'), rows.map(x => JSON.stringify(x) + '\n').join(''));
    for (const [t, rows] of Object.entries(tables)) {
      manifest.tables[t] = { rows: rows.length, pk: keys[t] || ['id'] };
      ndjson('tables/' + t, rows);
    }
    ndjson('auth_users', auth);
    edit?.(manifest, dir);
    writeFileSync(join(dir, 'BACKUP_MANIFEST.json'), JSON.stringify(manifest));
    writeFileSync(join(dir, 'block.cjs'), '(' + stub.toString() + ')();');
    const args = ['--require', join(dir, 'block.cjs'), cli, dir, '--target-url', url];
    if (includeAuth) args.push('--include-auth');
    if (apply) args.push('--apply');
    const result = spawnSync(process.execPath, [...args, ...extra], { encoding: 'utf8', timeout: 10_000,
      env: { TRACE: trace, FAULT: fault, RESTORE_SERVICE_ROLE_KEY: 'not-a-key', SUPABASE_PROJECT_REF: prod } });
    assert.ifError(result.error);
    const output = result.stdout + result.stderr;
    assert.doesNotMatch(output, /example@example|not-a-key|fake-secret|00000000-0000/);
    const calls = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(x => JSON.parse(x)) : [];
    return { status: result.status, calls, writes: calls.filter(x => x[0] === 'POST').map(x => x.slice(1, 3)), output };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('plan is local only and puts parents before children even in a reversed manifest', () => {
  const dry = run({ apply: false });
  assert.equal(dry.status, 0, dry.output);
  assert.deepEqual(dry.calls, []);
  assert.match(dry.output, /profiles\b[\s\S]*\blists\b[\s\S]*\blist_items\b/);
});

test('restore auth, parents and 501 children in dependency order, never following redirects', () => {
  const items = Array.from({ length: 501 }, (_, i) => ({ id: id(i + 3), list_id: id(2), show_id: String(i) }));
  const r = run({ tables: { ...graph, list_items: items } });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.writes, [['users', null], ['profiles', 1], ['lists', 1], ['list_items', 500], ['list_items', 1]]);
  assert.ok(r.calls.every(c => c[3] === 'error'));
  const reversed = run({ tables: { ...graph, list_items: items }, fault: 'reordered' });
  assert.equal(reversed.status, 0, reversed.output);
  const malformed = run({ tables: { ...graph, list_items: items }, fault: 'second-batch' });
  assert.equal(malformed.status, 1);
  assert.match(malformed.output, /list_items batch at row 501.*invalid primary key/);
  const changed = run({ tables: { ...graph, list_items: items }, fault: 'changed-after' });
  assert.equal(changed.status, 1);
  assert.match(changed.output, /list_items.*read-back/);
});

test('other dependency families include score calls, shares and photos', () => {
  const rows = {
    user_review_photos: [{ id: id(4), review_id: id(3), user_id: user.id, storage_path: user.id + '/photo' }],
    score_calls: [{ user_id: user.id, show_id: 't', called_score: 72 }],
    diary_shares: [share],
    plan_shares: [share],
    fantasy_entries: [entry],
    user_follows: [{ user_id: user.id, key: 'critic:test' }],
    reviews: [{ id: id(3), user_id: user.id, show_id: 't', rating: 4 }],
    profiles: graph.profiles,
    score_call_shows: [{ show_id: 't', opening_date: '2026-01-01', closes_at: '2026-01-01T01:00:00Z' }],
  };
  const r = run({ tables: rows });
  assert.equal(r.status, 0, r.output);
  const names = r.writes.map(a => a[0]);
  for (const [p, c] of [['profiles', 'reviews'], ['reviews', 'user_review_photos'], ['profiles', 'diary_shares'], ['score_call_shows', 'score_calls']]) {
    assert.ok(names.includes(p) && names.indexOf(p) < names.indexOf(c));
  }
  const other = { id: id(7), email: 'second@example.invalid' };
  rows.user_review_photos[0].storage_path = other.id + '/photo';
  const invalidPath = run({ tables: rows });
  assert.notEqual(invalidPath.status, 0);
  assert.deepEqual(invalidPath.calls, []);
  rows.user_review_photos[0].user_id = other.id;
  const wrong = run({ tables: rows, auth: [user, other] });
  assert.notEqual(wrong.status, 0);
  assert.deepEqual(wrong.calls, []);
  assert.match(wrong.output, /different owners/);
});

test('isolated subset does not widen or assume that a referenced parent already exists', () => {
  const a = run({ extra: ['--tables', 'profiles'] });
  assert.equal(a.status, 0, a.output);
  assert.deepEqual(a.writes, [['users', null], ['profiles', 1]]);
  const existing = run({ extra: ['--tables', 'list_items'], includeAuth: false, fault: 'existing-parent' });
  assert.equal(existing.status, 0, existing.output);
  assert.deepEqual(existing.writes, [['list_items', 1]]);
  for (const opt of [{ extra: ['--tables', 'list_items'] }, { includeAuth: false }]) {
    const r = run(opt);
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.writes, []);
  }
});

for (const [name, opt] of Object.entries({
  'unknown table selection': { extra: ['--tables', 'missing'] },
  'unknown switch': { extra: ['--inlcude-auth'] },
  'repeated table': { extra: ['--tables', 'lists,lists'] },
  'bare table flag': { extra: ['--tables'] },
  'empty table selection': { extra: ['--tables', ''] },
  'empty name in table selection': { extra: ['--tables', 'lists,,profiles'] },
  'whitespace only table selection': { extra: ['--tables', ' '] },
  'invalid auth metadata': { auth: [{ ...user, app_metadata: [] }] },
  'invalid account preferences': { auth: [{ ...user, user_metadata: 'fake-secret' }] },
  'unsafe archive column': { tables: { ...graph, profiles: [{ id: user.id, 'invalid&column': true }] } },
  'invalid share token': { tables: { diary_shares: [{ ...share, token: 'old' }], profiles: graph.profiles } },
  'empty share name': { tables: { plan_shares: [{ ...share, display_name: ' ' }], profiles: graph.profiles } },
  'invalid claim status': { tables: { critic_claims: [{ id: id(2), user_id: user.id, critic_slug: 'a',
    status: 'rejected', contact_email: user.email }] } },
  'invalid picks': { tables: { fantasy_entries: [{ ...entry, picks: [null] }] } },
  'import log without an owner': { tables: { import_fetch_log: [{ id: 1, slug: 't' }] } },
  'invalid follow key': { tables: { user_follows: [{ user_id: user.id, key: 'unknown:t' }] } },
  'unexpected extra target': { extra: ['--target-url', target] },
  'unsafe manifest key': { edit: m => { m.tables['../bad'] = { rows: 1, pk: ['id'] }; } },
  'unknown table with unreviewed dependencies': { tables: { future_child: [{ id: id(1) }] } },
  'duplicate primary key': { tables: { ...graph, lists: [...graph.lists, ...graph.lists] } },
  'key definition drift': { edit: m => { m.tables.list_items.pk = ['list_id']; } },
  'row count mismatch': { edit: m => { m.tables.list_items.rows = 3; } },
  'missing selected file': { edit: (_, dir) => rmSync(join(dir, 'tables/list_items.ndjson')) },
  'malformed last row': { edit: (_, dir) => writeFileSync(join(dir, 'tables/list_items.ndjson'), 'fake-secret') },
  'missing list': { tables: { ...graph, lists: [] } },
  'missing account': { tables: { ...graph, profiles: [{ id: id(2) }] } },
  'auth file truncated': { edit: m => { m.auth_users += 1; } },
  'duplicate user': { auth: [user, user] },
  'required unique field is null': { tables: { show_events: [{ id: 1, show_id: 'a', type: 'closing-moved', value: null }] } },
  'required unique field is absent': { tables: { watchlist: [{ id: id(2), user_id: user.id }], profiles: graph.profiles } },
  'invalid ban timestamp': { auth: [{ ...user, banned_until: 'unknown' }] },
  'invalid confirmation time': { auth: [{ ...user, email_confirmed_at: 'false' }] },
  'deleted account': { auth: [{ ...user, deleted_at: '2026-01-01T00:00:00Z' }] },
  'anonymous credential': { auth: [{ ...user, is_anonymous: true }] },
  'invalid archive day': { edit: m => { m.created = '2026-02-31T00:00:00Z'; } },
  'duplicate auth email': { auth: [user, { id: id(4), email: ' Example@EXAMPLE.invalid ' }] },
  'duplicate auth phone': { auth: [{ id: user.id, phone: '+10000000' }, { id: id(4), phone: '10000000' }] },
  'empty sign-in': { auth: [{ id: user.id, email: ' ', phone: '+' }] },
  'different ID repeats a unique key across batches': {
    tables: { ...graph, list_items: Array.from({ length: 501 }, (_, i) =>
      ({ id: id(9 + i), list_id: id(2), show_id: String(i % 500) })) },
  },
  'two pending claims for a user': {
    tables: { critic_claims: ['a', 'b'].map((critic_slug, i) =>
      ({ id: id(i), user_id: user.id, status: 'pending', critic_slug, contact_email: user.email })) },
  },
  'two approved claims for a critic': {
    auth: [user, { id: id(4), email: 'second@example.invalid' }],
    tables: { critic_claims: [user.id, id(4)].map(user_id =>
      ({ id: user_id, user_id, status: 'approved', critic_slug: 'a', contact_email: user.email })) },
  },
  'two unmatched imports with same computed index key': {
    tables: { unmatched_imports: [null, ''].map((venue, i) =>
      ({ id: i, user_id: user.id, title: 'Show', source: 'a', venue, date_seen: i ? '1900-01-01' : null })) },
  },
  'malformed key': { tables: { ...graph, lists: [{ id: 4, user_id: user.id }] } },
  'invalid target scheme': { url: 'http://rehearsal.supabase.co' },
  'target has credentials': { url: 'https://fake-secret@rehearsal.supabase.co' },
  'target contains path': { url: target + '/rest/v1' },
  'target query': { url: target + '?fake-secret' },
  'target fragment': { url: target + '#fake-secret' },
  'target port': { url: target + ':443' },
  'target encoded username': { url: 'https://fake%2Dsecret@rehearsal.supabase.co', extra: ['--allow-prod'] },
  'target international hostname': { url: 'https://réhearsal.supabase.co' },
  'non-project target with override': { url: 'https://example.invalid', extra: ['--allow-prod'] },
  'missing source ref': { prod: '' },
  'same project ignoring case': { prod: 'REHEARSAL' },
  'production override on unexpected project': { extra: ['--allow-prod'] },
})) {
  test('no side effects on ' + name, () => {
    const result = run(opt);
    assert.notEqual(result.status, 0, name);
    assert.deepEqual(result.calls, [], name);
  });
}

test('refuse nonempty targets and a configured signup integration before writing even auth', () => {
  const missing = run({ fault: 'schema' });
  assert.equal(missing.status, 1);
  assert.deepEqual(missing.writes, []);
  assert.match(missing.output, /lists cannot verify target/);
  for (const opt of [{ fault: 'occupied' }, { fault: 'kick', tables: { money_scorecard_signups: [{ email: user.email }] } }]) {
    const r = run(opt);
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.writes, []);
  }
});

test('only the intended auth identity may precede dependent writes', () => {
  for (const fault of ['wrong-id', 'duplicate']) {
    const r = run({ fault });
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.writes, [['users', null]]);
  }
});

test('re-read target data before reporting success, even when INSERT returned every row', () => {
  for (const fault of ['lost-account', 'lost-row', 'extra-row']) {
    const result = run({ fault });
    assert.equal(result.status, 1, fault);
    assert.match(result.output, /read-back/);
    assert.doesNotMatch(result.output, /Selected rows verified/);
  }
  const confirmed = run({ prod: 'REHEARSAL', extra: ['--allow-prod'] });
  assert.equal(confirmed.status, 0, confirmed.output);
  assert.match(confirmed.output, /Selected rows verified/);
});

test('reject provider error, interrupted send, silent row loss or trigger rewrite', () => {
  for (const fault of ['bad-body', 'timeout', 'truncated', 'rewrite', 'identity', 'lookalike']) {
    const r = run({ fault });
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.writes, [['users', null], ['profiles', 1]]);
    assert.match(r.output, /fresh|empty|partial/i);
  }
});

test('limited identity handling requires a structured provider code on an unreferenced log', () => {
  const opt = { tables: { import_fetch_log: [{ id: 700, slug: 'example', user_id: user.id }] }, includeAuth: false };
  const r = run({ ...opt, fault: 'identity' });
  assert.equal(r.status, 0, r.output);
  assert.deepEqual(r.writes, [['import_fetch_log', 1], ['import_fetch_log', 1]]);
  assert.match(r.output, /regenerat/i);
  const changed = run({ ...opt, fault: 'identity-changed' });
  assert.equal(changed.status, 1);
  assert.match(changed.output, /import_fetch_log.*read-back/);
  const err = run({ ...opt, fault: 'lookalike' });
  assert.notEqual(err.status, 0);
  assert.equal(err.writes.length, 1);
});

test('partial indexes, nullable fields and independent scopes allow valid combinations', () => {
  const tables = {
    profiles: graph.profiles,
    lists: [2, 3].map(i => ({ id: id(i), user_id: user.id, name: 'Fixture ' + i, share_slug: null })),
    list_items: [2, 3].map(i => ({ id: id(10 + i), list_id: id(i), show_id: 'same' })),
    critic_claims: ['declined', 'declined', 'pending', 'approved'].map((status, i) =>
      ({ id: id(i), user_id: user.id, status, critic_slug: 'a', contact_email: user.email })),
  };
  const r = run({ tables });
  assert.equal(r.status, 0, r.output);
});

test('ordering is stable and refuses cyclic dependencies', () => {
  const edges = { a: { parent: 'x' }, b: { parent: 'x' } };
  for (const names of [['x', 'a', 'b'], ['b', 'a', 'x']]) {
    assert.deepEqual(plan.orderTables(names, edges), ['x', 'a', 'b']);
  }
  assert.throws(() => plan.orderTables(['a', 'b'], { a: { x: 'b' }, b: { y: 'a' } }), /circular/);
});

test('custom account metadata must survive but the target manages linked providers', () => {
  const auth = [{ ...user, app_metadata: { provider: 'oauth', providers: ['oauth'], roles: ['standard'] },
    user_metadata: { display_name: 'Fixture' } }];
  const ok = run({ auth, fault: 'linked-provider', url: target.toUpperCase() + '/' });
  assert.equal(ok.status, 0, ok.output);
  for (const fault of ['missing-app', 'missing-name', 'wrong-role']) {
    const r = run({ auth, fault });
    assert.notEqual(r.status, 0);
    assert.deepEqual(r.writes, [['users', null]]);
  }
});

test('account access flags survive the import and are checked before loading public rows', () => {
  const phone = { id: user.id, phone: '+10000000', phone_confirmed_at: '2025-01-01T00:00:00Z' };
  const banned = { ...user, banned_until: new Date(Date.now() + 3600000).toISOString() };
  for (const [u, fault] of [[phone, 'phone'], [banned, 'ban']]) {
    const r = run({ auth: [u], fault });
    assert.equal(r.status, 0, r.output);
  }
  for (const [u, fault] of [[phone, 'wrong-phone'], [phone, 'lost-confirmation'],
    [user, 'unexpected-confirmation'], [banned, 'ignored-ban']]) {
    const r = run({ auth: [u], fault });
    assert.notEqual(r.status, 0, fault);
    assert.deepEqual(r.writes, [['users', null]]);
  }
});

test('a table the planner would refuse is named by the daily check', () => {
  assert.deepEqual(plan.unplannedTables({ reviews: { pk: ['id'] }, diary_refiles: { pk: ['id'] } }), []);
  assert.deepEqual(plan.unplannedTables({ reviews: { pk: ['user_id'] }, new_table: { pk: ['id'] }, constructor: { pk: ['id'] } }),
    ['reviews', 'new_table', 'constructor']);
  assert.ok(plan.mayRegenerate('diary_refiles'));
});
