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

test('file paths cannot leave the backup directory', () => {
  assert.ok(c.safeObjectPath('u-1/r_2/p.jpg'));
  for (const bad of ['../x', 'a/../../x', '/etc/x', 'a//b', 'a/./b', '', null, 'a b', 'a?b', 'a%2e', 'a\\b']) assert.ok(!c.safeObjectPath(bad), String(bad));
});

test('saveFiles copies bytes, tolerates a deleted file and stops on anything else', async (t) => {
  const fs = require('fs'); const path = require('path');
  const { saveFiles } = require('./supabase-backup-files');
  const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'files-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const get = async (url) => (url.endsWith('gone.jpg') ? new Response('{"error":"not_found"}', { status: 400 })
    : url.endsWith('down.jpg') ? new Response('busy', { status: 500 }) : new Response('abc'));
  const o = (n, s = 3) => ({ b: 'diary-photos', n, s });
  assert.deepStrictEqual(await saveFiles('http://x', {}, [o('u/p.jpg'), o('u/gone.jpg')], dir, get), { saved: 1, gone: 1, bytes: 3 });
  assert.strictEqual(fs.readFileSync(path.join(dir, 'diary-photos/u/p.jpg'), 'utf8'), 'abc');
  await assert.rejects(saveFiles('http://x', {}, [o('secret-id/down.jpg')], dir, get), (e) => /HTTP 500/.test(e.message) && !/secret-id/.test(e.message));
  await assert.rejects(saveFiles('http://x', {}, [o('u/p.jpg', 9)], dir, get), /got 3 bytes/);
  await assert.rejects(saveFiles('http://x', {}, Array.from({ length: 6 }, () => o('u/gone.jpg')), dir, get), /could not be read/);
  await assert.rejects(saveFiles('http://x', {}, [o('../p.jpg')], dir, get), /unsafe path/);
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
