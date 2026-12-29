'use strict';
const assert = require('assert');
const { test } = require('node:test');
const c = require('./supabase-backup-core');
test('supabase-backup-core', () => {
assert.deepStrictEqual(c.parseTableRows([{ t: 'a', pk: 'x,y' }]), [{ name: 'a', pk: ['x', 'y'] }]);
assert.throws(() => c.parseTableRows([{ t: 'a', pk: null }]), /no primary key/);
assert.throws(() => c.parseTableRows([]), /empty/);
assert.throws(() => c.parseTableRows([{ t: 'a;drop', pk: 'id' }]), /unexpected table/);
assert.strictEqual(c.keysetParams(['id'], null), null);
assert.deepStrictEqual(c.keysetParams(['id'], { id: 'u1' }), { id: 'gt.u1' });
assert.strictEqual(c.keysetParams(['user_id', 'show_id'], { user_id: 'u', show_id: 's"1' }).or,
  '(user_id.gt."u",and(user_id.eq."u",show_id.gt."s\\"1"))');
assert.deepStrictEqual(c.compareCounts({ a: 100, b: 0 }, { a: 101, b: 0 }), []);
assert.strictEqual(c.compareCounts({ a: 100 }, { a: 140 }).length, 1);
assert.strictEqual(c.compareCounts({ a: 100 }, {}).length, 1);
assert.strictEqual(c.compareCounts({ a: 1 }, { a: 1, z: 1 }).length, 1);
assert.strictEqual(c.compareCounts({ a: 0 }, { a: 3 }).length, 1);
assert.strictEqual(c.projectRefFromUrl('https://AbC123.supabase.co/'), 'abc123');
assert.strictEqual(c.projectRefFromUrl('https://example.com'), null);
});

test('a new storage bucket is reported until someone classifies it', () => {
  assert.deepStrictEqual(c.unlistedBuckets(['diary-photos', 'live-scores']), []);
  assert.deepStrictEqual(c.unlistedBuckets(['diary-photos', 'ticket-stubs', 'constructor']), ['ticket-stubs', 'constructor']);
  assert.deepStrictEqual(c.copiedBuckets(['live-scores', 'diary-photos']), ['diary-photos']);
  assert.match(c.OBJECTS_SQL, /in \('diary-photos', 'critic-photos'\)/);
});

test('file names are encoded and cannot leave the backup directory', () => {
  const { encodedPath } = require('./supabase-backup-files');
  assert.strictEqual(encodedPath('u-1/r_2/p.jpg'), 'u-1/r_2/p.jpg');
  assert.strictEqual(encodedPath('u/my photo é%2e?.jpg'), 'u/my%20photo%20%C3%A9%252e%3F.jpg');
  for (const bad of ['../x', 'a/../../x', '/etc/x', 'a//b', 'a/./b', '', null, 'a/\ud800', 'a/' + 'x'.repeat(256)]) assert.strictEqual(encodedPath(bad), null, String(bad).slice(0, 20));
});

test('saveFiles keeps going past bad files, reports them, and never names one', async (t) => {
  const fs = require('fs'); const path = require('path');
  const { saveFiles } = require('./supabase-backup-files');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const get = async (url) => {
    if (/gone|lost/.test(url)) return new Response('{"error":"not_found"}', { status: 400 });
    if (url.endsWith('down.jpg')) return new Response('busy', { status: 500 });
    if (url.endsWith('cut.jpg')) throw new Error('fetch failed for secret-id');
    return new Response('abc');
  };
  const o = (n, s = 3) => ({ b: 'diary-photos', n: `secret-id/${n}`, s });
  const all = ['a b.jpg', 'gone.jpg', 'lost.jpg', 'down.jpg', 'cut.jpg', '../x.jpg', 'same.jpg', 'same.jpg', 'last.jpg'].map((n) => o(n)).concat(o('short.jpg', 9));
  let calls = 0;
  const list = async () => (calls++ ? all.filter((x) => !x.n.endsWith('gone.jpg')) : all);
  const r = await saveFiles('http://x', {}, list, dir, { get });
  assert.deepStrictEqual({ ...r, failed: { ...r.failed } }, { saved: 3, bytes: 9, deleted: 1,
    failed: { 'listed but not found': 1, 'HTTP 500': 1, 'download error': 1, 'unusable name': 1, 'could not write': 1, 'wrong size': 1 } });
  assert.ok(!JSON.stringify(r).includes('secret-id'));
  assert.strictEqual(fs.readFileSync(path.join(dir, 'diary-photos/secret-id/a%20b.jpg'), 'utf8'), 'abc');
  const late = await saveFiles('http://x', {}, async () => [o('p.jpg'), o('q.jpg')], dir, { get, budgetMs: 0 });
  assert.deepStrictEqual({ saved: late.saved, failed: late.failed }, { saved: 0, failed: { 'out of time': 2 } });
});

test('schema snapshot puts triggers last, resets grants first and refuses an empty catalog', async () => {
  const { STEPS, snapshotSchema } = require('./supabase-schema-snapshot');
  const byName = new Map(STEPS.map(([n, sql]) => [sql, n]));
  const fake = async (sql) => (byName.has(sql) ? [{ d: `-- ${byName.get(sql)}` }] : [{ d: 'type mood' }]);
  const r = await snapshotSchema(fake);
  assert.match(r.post, /^-- triggers;\n$/);
  assert.ok(!r.pre.includes('triggers'));
  assert.ok(r.pre.indexOf('revoke all') < r.pre.indexOf('-- table_grants') && r.pre.indexOf('revoke all') > r.pre.indexOf('-- policies'));
  assert.deepStrictEqual(r.unsupported, ['type mood']);
  await assert.rejects(snapshotSchema(async () => []), /missing tables/);
});

test('sign-in settings keep everything except secret values, which are only named', () => {
  const { splitSignInSettings } = require('./supabase-backup-core');
  const base = { site_url: 'https://x', uri_allow_list: 'https://x/**', mailer_templates_magic_link_content: '<p>', smtp_host: 'h' };
  const r = splitSignInSettings({ ...base, external_google_secret: 'S1', smtp_pass: 'S2', external_apple_enabled: true, external_apple_secret: '', external_github_enabled: false, external_github_secret: '', sms_twilio_auth_token: 'S3',
    sms_vonage_api_key: null, password_min_length: 8, hook_custom_access_token_uri: 'u', hook_send_email_secrets: 'S4', rate_limit_token_refresh: 150 });
  assert.deepStrictEqual(Object.keys(r.settings).filter((k) => !(k in base)).sort(), ['external_apple_enabled', 'external_github_enabled', 'hook_custom_access_token_uri', 'password_min_length', 'rate_limit_token_refresh']);
  assert.deepStrictEqual(r.leftOut, ['external_google_secret', 'smtp_pass', 'external_apple_secret', 'sms_twilio_auth_token', 'hook_send_email_secrets']);
  assert.ok(!JSON.stringify(r).match(/S[1-4]/));
  assert.throws(() => splitSignInSettings({ message: 'Unauthorized' }), /unexpected/);
  assert.throws(() => splitSignInSettings({ ...base, uri_allow_list: null }), /unexpected/);
  assert.throws(() => splitSignInSettings(null), /unexpected/);
});

test('an unreadable settings answer never quotes the answer', async (t) => {
  t.mock.method(globalThis, 'fetch', async () => new Response('"SECRETVALUE" oops', { status: 200 }));
  await assert.rejects(require('./supabase-backup-core').signInSettings('r', 'k'), (e) => /unreadable/.test(e.message) && !/SECRET/.test(e.message));
});
