import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const AC = createRequire(import.meta.url)('./archive-cdx.js');
const CDX = 'https://web.archive.org/cdx/search/cdx?url=nytimes.com/2026/*&matchType=prefix';
const env = { IA_S3_ACCESS_KEY: 'AK', IA_S3_SECRET_KEY: 'SK' };

test('LOW auth header added when both keys set', () => {
  assert.deepEqual(AC.iaAuthHeaders(env), { Authorization: 'LOW AK:SK' });
  assert.equal(AC.archiveRequestHeaders(CDX, { 'User-Agent': 'x' }, env).Authorization, 'LOW AK:SK');
});
test('omitted when keys missing or partial', () => {
  assert.deepEqual(AC.iaAuthHeaders({}), {});
  assert.deepEqual(AC.iaAuthHeaders({ IA_S3_ACCESS_KEY: 'AK' }), {});
  assert.equal(AC.archiveRequestHeaders(CDX, { a: '1' }, {}).Authorization, undefined);
});
test('never leaks keys to non-archive hosts', () => {
  assert.equal(AC.archiveRequestHeaders('https://www.nytimes.com/x', {}, env).Authorization, undefined);
});
test('fetchArchiveIndex sends the header on CDX requests', async () => {
  const old = { ...process.env }; Object.assign(process.env, env);
  let seen;
  try {
    await AC.fetchArchiveIndex(CDX, { fetchImpl: async (u, o) => { seen = o.headers; return { status: 200, ok: true, text: async () => '' }; } });
  } finally { delete process.env.IA_S3_ACCESS_KEY; delete process.env.IA_S3_SECRET_KEY; Object.assign(process.env, old); }
  assert.equal(seen.Authorization, 'LOW AK:SK');
});
